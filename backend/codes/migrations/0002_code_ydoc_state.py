# Generated manually for Code CRDT binary persistence

from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('codes', '0001_initial'),
    ]

    operations = [
        migrations.AddField(
            model_name='code',
            name='ydoc_epoch',
            field=models.CharField(blank=True, default='', max_length=64),
        ),
        migrations.AddField(
            model_name='code',
            name='ydoc_state',
            field=models.BinaryField(blank=True, null=True),
        ),
    ]
